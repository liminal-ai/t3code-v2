import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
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
import * as LimbaseMigration from "./LimbaseMigration.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claude-limbase");
const modelSelection = { instanceId, model: "claude-opus-4-7" };
const threadId = ThreadId.make("thread:limbase-edit-first");

/** How the turns with these texts fail, and what they leave. Any other turn completes. */
const FAILING = {
  // Limbase refuses the prompt, so no model sees it.
  "REFUSED PROMPT": [],
  // The provider refuses the request, which Claude Code reports as an assistant message of its own.
  "REJECTED REQUEST": [{ type: "assistant_message", text: "API Error: 400 from the provider" }],
  "PARTIAL WORK": [
    { type: "file_change", fileName: "half-done.ts" },
    { type: "assistant_message", text: "I changed half-done.ts", model: "claude-opus-4-7" },
  ],
  "PARTIAL REPLY": [
    { type: "assistant_message", text: "Half an answer", model: "claude-opus-4-7" },
  ],
} as const;

/** A provider that ends each turn at once and, as Claude's does, resets onto a row with a new id. */
const resettingAdapter = (
  cwd: string,
  sent: Array<ProviderAdapter.ProviderAdapterTurnInput>,
  /** The native sessions whose file is gone. */
  lost: ReadonlySet<string> = new Set(),
): ProviderAdapter.ProviderAdapter["Service"] => {
  const turns: Parameters<typeof McpToolkitSupport.makeScriptedProviderAdapter>[0]["turns"] = [];
  let limbaseThreads = 0;
  let sessions = 0;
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
          Effect.map(session.ensureThread(threadInput), (row) => {
            const kept = threadInput.existingProviderThread?.nativeMetadata?.limbaseThreadId;
            return {
              ...row,
              nativeThreadRef: {
                driver,
                nativeId: `native:ensured:${++sessions}`,
                strength: "strong" as const,
              },
              nativeMetadata: { limbaseThreadId: kept ?? `th_${++limbaseThreads}` },
            };
          }),
        // As Claude's does for a session with no file.
        resumeThread: (threadInput) =>
          lost.has(threadInput.providerThread.nativeThreadRef?.nativeId ?? "")
            ? Effect.fail(
                new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver,
                  providerSessionId: session.providerSessionId,
                  providerThreadId: threadInput.providerThread.id,
                  cause: "no conversation to resume",
                }),
              )
            : session.resumeThread(threadInput),
        startTurn: (turn) =>
          Effect.gen(function* () {
            sent.push(turn);
            yield* session.startTurn(turn);
            const { events } = turns.at(-1)!;
            const now = yield* DateTime.now;
            const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
            const asked = Object.entries(FAILING).find(([text]) =>
              turn.message.text.endsWith(text),
            );
            const left: ReadonlyArray<{
              readonly type: string;
              readonly text?: string;
              readonly fileName?: string;
              readonly model?: string;
            }> = asked?.[1] ?? [];
            const model = left.find((item) => item.model !== undefined)?.model;
            const status = asked === undefined ? "completed" : "failed";
            for (const [index, { type, text, fileName }] of left.entries()) {
              yield* Queue.offer(events, {
                type: "turn_item.updated",
                driver,
                turnItem: {
                  id: TurnItemId.make(`item:${turn.attemptId}:${index}`),
                  threadId,
                  runId: turn.runId,
                  nodeId: turn.rootNodeId,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: turn.runOrdinal * 100 + 10 + index,
                  status: "completed",
                  title: null,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  ...(type === "file_change"
                    ? { type, fileName: fileName! }
                    : {
                        type: "assistant_message",
                        messageId: MessageId.make(`message:${turn.attemptId}:${index}`),
                        text: text!,
                        streaming: false,
                      }),
                } satisfies OrchestrationV2TurnItem,
              });
            }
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
                status,
                startedAt: now,
                completedAt: now,
                ...(model === undefined ? {} : { model }),
              },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: turn.providerThread.id,
              providerTurnId,
              runOrdinal: turn.runOrdinal,
              ...(status === "completed"
                ? { status, failure: null }
                : {
                    status,
                    failureItemOrdinal: turn.runOrdinal * 100 + 90,
                    failure: {
                      class: "provider_error" as const,
                      message: "the scripted turn failed",
                      code: null,
                      retryable: false,
                    },
                  }),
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
  /** Sends without waiting for a checkpoint, for a turn that may fail. */
  const settle = (text: string, status: "completed" | "failed") =>
    Effect.gen(function* () {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`command:settle:${text}`),
        threadId,
        messageId: MessageId.make(`message:${text}`),
        text,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const { runs } = yield* until(({ runs }) => runs.at(-1)?.status === status);
      return runs.at(-1)!;
    });
  return { orchestrator, send, settle, editFirst };
});

const startThread = Effect.fn("startThread")(function* (
  client: Effect.Success<typeof makeClient>,
  cwd: string,
) {
  yield* client.orchestrator.dispatch({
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
      const client = yield* makeClient;
      const { send, editFirst } = client;
      yield* startThread(client, cwd);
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

it.live("hands a rebound thread its answered turns and partial work, and no failed send", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* checkpointWorkspace("limbase-rebind");
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-rebind-" });
    const sent: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
    const lost = new Set(["session-new"]);
    const adapter = resettingAdapter(cwd, sent, lost);
    const server = (recoverOnStartup: boolean) =>
      ProviderReplayHarness.layerWithRegistry(
        { name: "limbase-rebind" },
        ProviderAdapterRegistry.layerSingle(adapter),
        {
          databaseLayer: SqlitePersistence.layerFromPath(path.join(directory, "state.sqlite")).pipe(
            Layer.provide(NodeServices.layer),
          ),
          recoverOnStartup,
        },
      ).pipe(Layer.fresh);
    const handedOver = () => {
      const { message, providerThread } = sent.at(-1)!;
      assert.equal(providerThread.nativeMetadata?.limbaseThreadId, "th_new");
      assert.include(message.text, "ANSWERED");
      assert.include(message.text, "PARTIAL WORK");
      assert.include(message.text, "half-done.ts");
      assert.include(message.text, "PARTIAL REPLY");
      assert.include(message.text, "Half an answer");
      assert.include(message.text, "run-status=failed");
      for (const text of ["EDITED AWAY", "REFUSED PROMPT", "REJECTED REQUEST", "API Error"])
        assert.notInclude(message.text, text);
    };

    yield* Effect.gen(function* () {
      const client = yield* makeClient;
      const { orchestrator, send, settle, editFirst } = client;
      yield* startThread(client, cwd);
      yield* send("EDITED AWAY");
      yield* editFirst("first");
      yield* send("ANSWERED");
      for (const text of Object.keys(FAILING)) yield* settle(text, "failed");
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      yield* orchestrator.dispatch({
        type: "thread.limbase.bind",
        commandId: CommandId.make("command:bind"),
        threadId,
        providerInstanceId: instanceId,
        limbaseThreadId: "th_new",
        sessionId: "session-new",
        ifLastRun: runs.at(-1)!.ordinal,
        ifHistory: LimbaseMigration.historyDigest(runs),
      });
      yield* settle("GO ON", "completed");
      handedOver();
      assert.isTrue(sent.at(-1)!.message.text.endsWith("GO ON"));
    }).pipe(Effect.provide(server(false)));

    // The recovered session's file goes too, and only that is known after a restart.
    lost.add(sent.at(-1)!.providerThread.nativeThreadRef!.nativeId!);
    yield* Effect.gen(function* () {
      const { settle } = yield* makeClient;
      yield* settle("AND ON", "completed");
      handedOver();
      assert.include(sent.at(-1)!.message.text, "GO ON");
    }).pipe(Effect.provide(server(true)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
