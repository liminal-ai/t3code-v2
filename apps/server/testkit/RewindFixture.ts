/** A thread with two finished runs in a real Git folder, for driving a rewind through its outbox effect. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type CommandId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import {
  makeCheckpointScope,
  makeRollbackAdapter,
  makeRootTurnNode,
} from "./CheckpointFixtures.ts";
import {
  makeProviderThread,
  makeRun,
  makeThread,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "./PersistenceFixtures.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

export const threadId = ThreadId.make("thread:rewind");
const providerThreadId = ProviderThreadId.make("provider-thread:rewind");
const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-sonnet-4-6" };
const scopeId = CheckpointScopeId.make("checkpoint-scope:rewind");
const checkpointId = (ordinal: number) => CheckpointId.make(`checkpoint:rewind:${ordinal}`);
/** The last answer of run `ordinal`, where a rewind to its end pins the conversation. */
export const answerOf = (ordinal: number) => `answer-${ordinal}`;

export interface RewindWorld {
  readonly workspace: string;
  /** What the rewind did outside T3's own records, in order. */
  readonly effects: Array<"session" | "conversation">;
  /** Runs before each of those, such as to read what was saved by then or to fail it. */
  before: (effect: "session" | "conversation") => Effect.Effect<void>;
}

export const makeRewindWorld = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const workspace = yield* fileSystem.realPath(
    // Run 1 left what the first commit holds.
    yield* checkpointWorkspace("rewind", { "notes.txt": "after run 1\n" }),
  );
  return { workspace, effects: [], before: () => Effect.void } satisfies RewindWorld as RewindWorld;
}).pipe(Effect.provide(NodeServices.layer));

const adapterOf = (world: RewindWorld): ProviderAdapter.ProviderAdapter["Service"] => {
  const base = makeRollbackAdapter({ instanceId, driver });
  const happen = (effect: "session" | "conversation") =>
    Effect.suspend(() => {
      world.effects.push(effect);
      return world.before(effect);
    });
  return {
    ...base,
    openSession: (input) =>
      happen("session").pipe(
        Effect.andThen(base.openSession(input)),
        Effect.map((session) => ({
          ...session,
          rollbackThread: (rollback) =>
            happen("conversation").pipe(
              Effect.andThen(session.rollbackThread(rollback)),
              Effect.map((snapshot) => ({
                ...snapshot,
                providerThread: {
                  ...snapshot.providerThread,
                  nativeConversationHeadRef: {
                    driver,
                    nativeId: answerOf(rollback.target.appRunOrdinal),
                    strength: "weak" as const,
                  },
                },
              })),
            ),
        })),
      ),
  };
};

/** The orchestration runtime with its effect worker off, so a test claims each effect itself. */
export const layerRewind = (world: RewindWorld) => {
  const layerPlatform = Layer.merge(NodeServices.layer, NodeCrypto.layer);
  const layerDatabase = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    ProviderReplayHarness.layerWithRegistry(
      { name: "rewind" },
      ProviderAdapterRegistry.layerFromAdapters([adapterOf(world)]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        settings: ProviderReplayHarness.enabledInstanceSettings({ driver, modelSelection }),
      },
    ),
    layerDatabase,
    layerPlatform,
  ).pipe(Layer.provide(layerPlatform));
};

export const notes = Effect.fnUntraced(function* (world: RewindWorld) {
  const { fileSystem, path } = yield* platform;
  return yield* fileSystem.readFileString(path.join(world.workspace, "notes.txt"));
});

export const writeNotes = Effect.fnUntraced(function* (world: RewindWorld, contents: string) {
  const { fileSystem, path } = yield* platform;
  yield* fileSystem.writeFileString(path.join(world.workspace, "notes.txt"), contents);
});

const platform = Effect.all({ fileSystem: FileSystem.FileSystem, path: Path.Path });

/** Two completed runs; the folder holds what run 2 wrote. */
export const seedRewindThread = Effect.fn("seedRewindThread")(function* (
  world: RewindWorld,
  providerThread: Partial<OrchestrationV2ProviderThread> = {},
) {
  const eventSink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const scope = makeCheckpointScope(threadId, scopeId, now, {
    providerThreadId,
    cwd: world.workspace,
  });
  const runs = [1, 2].flatMap((ordinal): ReadonlyArray<OrchestrationV2DomainEvent> => {
    const runId = RunId.make(`run:rewind:${ordinal}`);
    const nodeId = NodeId.make(`node:rewind:${ordinal}`);
    const attemptId = RunAttemptId.make(`attempt:rewind:${ordinal}`);
    const providerTurnId = ProviderTurnId.make(`turn:rewind:${ordinal}`);
    const common = { threadId, runId, providerInstanceId: instanceId, occurredAt: now };
    return [
      runEvent(
        `seed:run:${ordinal}`,
        "run.created",
        makeRun(threadId, runId, now, {
          ordinal,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          rootNodeId: nodeId,
          activeAttemptId: attemptId,
        }),
      ),
      {
        ...common,
        id: EventId.make(`seed:node:${ordinal}`),
        type: "node.updated",
        nodeId,
        payload: {
          ...makeRootTurnNode(threadId, runId, nodeId, scopeId, providerThreadId, now),
          providerTurnId,
        },
      },
      {
        ...common,
        id: EventId.make(`seed:attempt:${ordinal}`),
        type: "run-attempt.created",
        payload: {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId: nodeId,
          providerInstanceId: instanceId,
          providerThreadId,
          providerTurnId,
          reason: "initial",
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      },
      {
        ...common,
        id: EventId.make(`seed:turn:${ordinal}`),
        type: "provider-turn.updated",
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId,
          runAttemptId: attemptId,
          nativeTurnRef: { driver, nativeId: answerOf(ordinal), strength: "strong" },
          ordinal,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      },
    ];
  });
  yield* eventSink.write({
    events: [
      threadCreatedEvent(
        "seed:thread",
        makeThread(threadId, now, {
          projectId: ProjectId.make("project:rewind"),
          providerInstanceId: instanceId,
          modelSelection,
          worktreePath: world.workspace,
          activeProviderThreadId: providerThreadId,
        }),
      ),
      providerThreadUpdatedEvent(
        "seed:provider-thread",
        makeProviderThread(threadId, providerThreadId, now, {
          driver,
          providerInstanceId: instanceId,
          providerSessionId: ProviderSessionId.make("provider-session:rewind"),
          nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
          lastRunOrdinal: 2,
          ...providerThread,
        }),
      ),
      {
        id: EventId.make("seed:scope"),
        type: "checkpoint-scope.created",
        threadId,
        nodeId: scope.nodeId,
        occurredAt: now,
        payload: scope,
      },
      ...runs,
      {
        id: EventId.make("seed:checkpoint"),
        type: "checkpoint.captured",
        threadId,
        nodeId: scope.nodeId,
        occurredAt: now,
        payload: {
          id: checkpointId(1),
          threadId,
          scopeId,
          runId: RunId.make("run:rewind:1"),
          nodeId: scope.nodeId,
          parentCheckpointId: null,
          ordinalWithinScope: 1,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("HEAD"),
          status: "ready",
          files: [],
          capturedAt: now,
        },
      },
    ],
  });
  yield* writeNotes(world, "after run 2\n");
});

export const projection = Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
  orchestrator.getThreadProjection(threadId),
);

export const effectOf = Effect.fnUntraced(function* (commandId: CommandId) {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  return (yield* outbox.listByCommandId(commandId))[0]!;
});

/** Runs every effect that is due, past the retry delay of one that just failed. */
export const drain = Effect.gen(function* () {
  yield* TestClock.adjust("1 minute");
  yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
});

/** Asks for a rewind to the end of run 1, files included, and leaves its effect to `drain`. */
export const requestRewind = Effect.fn("requestRewind")(function* (commandId: CommandId) {
  yield* (yield* Orchestrator.OrchestratorV2).dispatch({
    type: "checkpoint.rollback",
    commandId,
    threadId,
    checkpointId: checkpointId(1),
    scopeId,
  });
});

/** The server died before the effect settled, and started again. */
export const restartBeforeSettled = Effect.fn("restartBeforeSettled")(function* (
  commandId: CommandId,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE orchestration_v2_effect_outbox
    SET status = 'running', lease_owner = 'lost-process', completed_at = NULL
    WHERE command_id = ${commandId}
  `;
  yield* (yield* EffectOutbox.EffectOutboxV2).reconcileAfterProcessLoss;
});
