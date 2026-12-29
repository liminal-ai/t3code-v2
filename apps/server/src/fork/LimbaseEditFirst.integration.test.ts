import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claude-limbase");
const modelSelection = { instanceId, model: "claude-opus-4-7" };
const threadId = ThreadId.make("thread:limbase-edit-first");

/** A provider that completes each turn at once and, as Claude's does, resets onto a row with a new id. */
const resettingAdapter = (
  cwd: string,
  sent: Array<ProviderAdapter.ProviderAdapterTurnInput>,
): ProviderAdapter.ProviderAdapter["Service"] => {
  const turns: Parameters<typeof McpToolkitSupport.makeScriptedProviderAdapter>[0]["turns"] = [];
  let limbaseThreads = 0;
  const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId,
    driver,
    model: modelSelection.model,
    cwd,
    capabilities: ClaudeProviderCapabilities,
    turns,
  });
  return {
    ...adapter,
    openSession: (input) =>
      Effect.map(adapter.openSession(input), (session) => ({
        ...session,
        ensureThread: (threadInput) =>
          Effect.map(session.ensureThread(threadInput), (row) => ({
            ...row,
            nativeMetadata: { limbaseThreadId: `th_${++limbaseThreads}` },
          })),
        startTurn: (turn) =>
          Effect.gen(function* () {
            sent.push(turn);
            yield* session.startTurn(turn);
            const { events } = turns.at(-1)!;
            const now = yield* DateTime.now;
            const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: providerTurnId,
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: null,
                ordinal: turn.providerTurnOrdinal,
                status: "completed",
                startedAt: now,
                completedAt: now,
              },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: turn.providerThread.id,
              providerTurnId,
              runOrdinal: turn.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
          }),
        rollbackThread: ({ providerThread, target }) => {
          assert.equal(target.type, "thread_start");
          const limbaseThreadId = `th_${++limbaseThreads}`;
          return Effect.succeed({
            providerThread: {
              ...providerThread,
              id: ProviderThreadId.make(`provider-thread:reset:${limbaseThreadId}`),
              nativeThreadRef: {
                driver,
                nativeId: `native:${limbaseThreadId}`,
                strength: "strong",
              },
              nativeMetadata: {
                limbaseThreadId,
                limbaseAlias: `${providerThread.id}:${limbaseThreadId}`,
              },
            } satisfies OrchestrationV2ProviderThread,
            messages: [],
            runtimeRequests: [],
          });
        },
      })),
  };
};

/** Drives the thread on one running server. */
const makeClient = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const until = (reached: (projection: OrchestrationV2ThreadProjection) => boolean) =>
    Effect.gen(function* () {
      yield* worker.drain();
      const afterSequence = yield* eventSink.latestSequence();
      const current = yield* orchestrator.getThreadProjection(threadId);
      if (reached(current)) return current;
      const [next] = yield* eventSink.stream({ afterSequence }).pipe(
        Stream.mapEffect(() => orchestrator.getThreadProjection(threadId)),
        Stream.filter(reached),
        Stream.take(1),
        Stream.runCollect,
      );
      return next!;
    });
  const send = (text: string) =>
    Effect.gen(function* () {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`command:send:${text}`),
        threadId,
        messageId: MessageId.make(`message:${text}`),
        text,
        attachments: [],
        modelSelection,
        deliveryIntent: "auto",
        dispatchMode: { type: "start_immediately" },
      });
      // The checkpoint an edit rewinds to is recorded after the turn ends.
      return yield* until(({ runs, checkpoints }) => {
        const run = runs.at(-1);
        return (
          run?.status === "completed" &&
          checkpoints.some((checkpoint) => checkpoint.runId === run.id)
        );
      });
    });
  const editFirst = (name: string) =>
    Effect.gen(function* () {
      const { checkpoints } = yield* orchestrator.getThreadProjection(threadId);
      const start = checkpoints.find((checkpoint) => checkpoint.ordinalWithinScope === 0)!;
      yield* orchestrator.dispatch({
        type: "checkpoint.rollback",
        commandId: CommandId.make(`command:rollback:${name}`),
        threadId,
        checkpointId: start.id,
        scopeId: start.scopeId,
        restoreFiles: false,
      });
      return yield* until((projection) =>
        projection.runs.every((run) => run.status === "rolled_back"),
      );
    });
  return { orchestrator, send, editFirst };
});

it.live("keeps a reset row's id, Limbase thread and alias across restarts and a second reset", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* checkpointWorkspace("limbase-edit-first");
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-edit-first-" });
    const sent: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
    const adapter = resettingAdapter(cwd, sent);
    // Each build is a server on the same database file, with nothing of the last one in memory.
    const server = (recoverOnStartup: boolean) =>
      ProviderReplayHarness.layerWithRegistry(
        { name: "limbase-edit-first" },
        ProviderAdapterRegistry.layerSingle(adapter),
        {
          databaseLayer: SqlitePersistence.layerFromPath(path.join(directory, "state.sqlite")).pipe(
            Layer.provide(NodeServices.layer),
          ),
          recoverOnStartup,
        },
      ).pipe(Layer.fresh);
    const lastSent = () => {
      const { message, providerThread } = sent.at(-1)!;
      return [message.text, providerThread.id, providerThread.nativeMetadata];
    };

    const rowId = yield* Effect.gen(function* () {
      const { orchestrator, send, editFirst } = yield* makeClient;
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:create"),
        threadId,
        projectId: ProjectId.make("project:limbase-edit-first"),
        title: "Edit first",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });
      const { thread } = yield* send("ALPHA");
      const id = thread.activeProviderThreadId!;
      assert.deepEqual(lastSent(), ["ALPHA", id, { limbaseThreadId: "th_1" }]);
      yield* editFirst("first");
      return id;
    }).pipe(Effect.provide(server(false)));

    yield* Effect.gen(function* () {
      const { send, editFirst } = yield* makeClient;
      yield* send("DELTA");
      assert.deepEqual(lastSent(), [
        "DELTA",
        rowId,
        { limbaseThreadId: "th_2", limbaseAlias: `${rowId}:th_2` },
      ]);
      yield* editFirst("second");
    }).pipe(Effect.provide(server(true)));

    yield* Effect.gen(function* () {
      const { send } = yield* makeClient;
      const { thread, providerThreads } = yield* send("ECHO");
      assert.deepEqual(lastSent(), [
        "ECHO",
        rowId,
        { limbaseThreadId: "th_3", limbaseAlias: `${rowId}:th_3` },
      ]);
      assert.equal(thread.activeProviderThreadId, rowId);
      assert.lengthOf(providerThreads, 1);
    }).pipe(Effect.provide(server(true)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
