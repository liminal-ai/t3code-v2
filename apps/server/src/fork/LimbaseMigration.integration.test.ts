import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LimbaseMigration from "./LimbaseMigration.ts";
import * as LimbaseMigrationRoute from "./LimbaseMigrationRoute.ts";

const CLAUDE = ProviderDriverKind.make("claudeAgent");
const CODEX = ProviderDriverKind.make("codex");
const PI = ProviderDriverKind.make("pi");
const PLAIN: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-4-7",
  options: [{ id: "effort", value: "medium" }],
};
const LIMBASE = ProviderInstanceId.make("claude-limbase");
const CODEX_SELECTION: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-6-luna",
};
const PI_SELECTION: ModelSelection = {
  instanceId: ProviderInstanceId.make("pi"),
  model: "pi-fixture",
};
const MIGRATED_SESSION = "00000000-0000-4000-8000-00000000beef";
const COMPACTING_PROMPT = "compact as you answer";
const LIMBASE_THREAD = "th_migrated_fixture";

const codexThreadIdOf = (threadId: string) => {
  const hex = LimbaseMigration.sha256Hex(threadId);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

interface Turn {
  readonly instanceId: ProviderInstanceId;
  readonly providerThreadId: ProviderThreadId;
  readonly nativeThreadId: string | null;
  readonly text: string;
  readonly ordinal: number;
}

/** A provider that completes each turn at once, records what it was sent, and can hold a turn. */
const fakeAdapter = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly turns: Ref.Ref<ReadonlyArray<Turn>>;
  readonly injected: Ref.Ref<number>;
  readonly hold?: {
    readonly ordinal: number;
    readonly started: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  };
}): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId: input.instanceId,
  driver: input.driver,
  getCapabilities: () =>
    Effect.succeed(
      input.driver === CLAUDE ? ClaudeProviderCapabilities : CodexProviderCapabilities,
    ),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: (sessionInput) =>
    Effect.gen(function* () {
      const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterEvent>();
      const now = yield* DateTime.now;
      const providerSession: OrchestrationV2ProviderSession = {
        id: sessionInput.providerSessionId,
        driver: input.driver,
        providerInstanceId: input.instanceId,
        status: "ready",
        cwd: sessionInput.runtimePolicy.cwd ?? process.cwd(),
        model: "fixture",
        capabilities:
          input.driver === CLAUDE ? ClaudeProviderCapabilities : CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const fail = (detail: string) =>
        Effect.fail(
          new ProviderAdapter.ProviderAdapterProtocolError({ driver: input.driver, detail }),
        );
      const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
        instanceId: input.instanceId,
        driver: input.driver,
        providerSessionId: sessionInput.providerSessionId,
        providerSession,
        events: Stream.fromPubSub(events),
        ensureThread: (threadInput) =>
          Effect.gen(function* () {
            const createdAt = yield* DateTime.now;
            const nativeThreadId =
              input.driver === CODEX
                ? codexThreadIdOf(threadInput.threadId)
                : `${input.instanceId}:${threadInput.threadId}`;
            return {
              id: ProviderThreadId.make(`provider-thread:${nativeThreadId}`),
              driver: input.driver,
              providerInstanceId: input.instanceId,
              providerSessionId: sessionInput.providerSessionId,
              appThreadId: threadInput.threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: input.driver,
                nativeId: nativeThreadId,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt,
              updatedAt: createdAt,
            } satisfies OrchestrationV2ProviderThread;
          }),
        resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
        injectHistory: () => Ref.update(input.injected, (count) => count + 1).pipe(Effect.as(true)),
        compactThread: () => fail("unused"),
        startTurn: (turnInput) =>
          Effect.gen(function* () {
            yield* Ref.update(input.turns, (turns) => [
              ...turns,
              {
                instanceId: input.instanceId,
                providerThreadId: turnInput.providerThread.id,
                nativeThreadId: turnInput.providerThread.nativeThreadRef?.nativeId ?? null,
                text: turnInput.message.text,
                ordinal: turnInput.runOrdinal,
              },
            ]);
            if (input.hold !== undefined && turnInput.runOrdinal === input.hold.ordinal) {
              yield* Deferred.succeed(input.hold.started, undefined);
              yield* Deferred.await(input.hold.release);
            }
            const at = yield* DateTime.now;
            const providerTurnId = ProviderTurnId.make(
              `provider-turn:${input.instanceId}:${turnInput.threadId}:${turnInput.runOrdinal}`,
            );
            const published: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent> = [
              {
                type: "provider_turn.updated",
                driver: input.driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: turnInput.providerThread.id,
                  nodeId: turnInput.rootNodeId,
                  runAttemptId: turnInput.attemptId,
                  nativeTurnRef: {
                    driver: input.driver,
                    nativeId: `native-turn:${input.instanceId}:${turnInput.runOrdinal}`,
                    strength: "strong",
                  },
                  ordinal: turnInput.runOrdinal,
                  status: "completed",
                  startedAt: at,
                  completedAt: at,
                },
              },
              {
                type: "turn_item.updated",
                driver: input.driver,
                turnItem: {
                  id: TurnItemId.make(`turn-item:${input.instanceId}:${turnInput.runOrdinal}`),
                  threadId: turnInput.threadId,
                  runId: turnInput.runId,
                  nodeId: turnInput.rootNodeId,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: turnInput.runOrdinal * 100 + 1,
                  status: "completed",
                  title: null,
                  startedAt: at,
                  completedAt: at,
                  updatedAt: at,
                  type: "assistant_message",
                  messageId: MessageId.make(
                    `message:${input.instanceId}:${turnInput.runOrdinal}:assistant`,
                  ),
                  text: `Reply ${turnInput.runOrdinal}`,
                  streaming: false,
                },
              },
              ...(turnInput.message.text === COMPACTING_PROMPT
                ? [
                    {
                      type: "turn_item.updated" as const,
                      driver: input.driver,
                      turnItem: {
                        id: TurnItemId.make(
                          `turn-item:${input.instanceId}:${turnInput.runOrdinal}:compaction`,
                        ),
                        threadId: turnInput.threadId,
                        runId: turnInput.runId,
                        nodeId: turnInput.rootNodeId,
                        providerThreadId: turnInput.providerThread.id,
                        providerTurnId,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: turnInput.runOrdinal * 100 + 2,
                        status: "completed" as const,
                        title: null,
                        startedAt: at,
                        completedAt: at,
                        updatedAt: at,
                        type: "compaction" as const,
                        driver: input.driver,
                      },
                    },
                  ]
                : []),
              {
                type: "turn.terminal",
                driver: input.driver,
                providerThreadId: turnInput.providerThread.id,
                providerTurnId,
                runOrdinal: turnInput.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              },
            ];
            for (const event of published) yield* PubSub.publish(events, event);
          }),
        steerTurn: () => Effect.void,
        interruptTurn: () => Effect.void,
        respondToRuntimeRequest: () => Effect.void,
        readThreadSnapshot: () => fail("unused"),
        rollbackThread: () => fail("unused"),
        forkThread: () => fail("unused"),
      };
      return runtime;
    }),
});

const harness = (
  name: string,
  cwd: string,
  adapters: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>,
) =>
  ProviderReplayHarness.layerWithRegistry(
    {
      name,
      runtimePolicyOverride: {
        cwd,
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
      },
    },
    Layer.succeed(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
        get: (instanceId) => {
          const adapter = adapters.find((candidate) => candidate.instanceId === instanceId);
          return adapter === undefined
            ? Effect.fail(
                new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
              )
            : Effect.succeed(adapter);
        },
        list: () => Effect.succeed(adapters.map((adapter) => adapter.instanceId)),
        getMetadata: (instanceId) => {
          const adapter = adapters.find((candidate) => candidate.instanceId === instanceId);
          return adapter === undefined
            ? Effect.fail(
                new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
              )
            : Effect.succeed({
                driver: adapter.driver,
                continuationKey: `${adapter.instanceId}:history`,
                enabled: true,
                capabilities:
                  adapter.driver === CLAUDE
                    ? ClaudeProviderCapabilities
                    : CodexProviderCapabilities,
              });
        },
      }),
    ),
  );

const waitForIdle = Effect.fn("LimbaseMigrationTest.waitForIdle")(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const isIdle = (projection: OrchestrationV2ThreadProjection) =>
    projection.runs.every(
      (run) => !["queued", "starting", "running", "waiting"].includes(run.status),
    );
  const afterSequence = yield* eventSink.latestSequence();
  const current = yield* orchestrator.getThreadProjection(threadId);
  if (isIdle(current)) return current;
  const [idle] = yield* eventSink.stream({ afterSequence }).pipe(
    Stream.mapEffect(() => orchestrator.getThreadProjection(threadId)),
    Stream.filter(isIdle),
    Stream.take(1),
    Stream.runCollect,
  );
  return idle!;
});

const scenario = Effect.fn("LimbaseMigrationTest.scenario")(function* (
  key: string,
  cwd: string,
  modelSelection: ModelSelection = PLAIN,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const threadId = ThreadId.make(`thread:limbase-migration:${key}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:${key}:create`),
    threadId,
    projectId: ProjectId.make(`project:${key}`),
    title: "Migrated thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: cwd,
  });
  const projection = () => orchestrator.getThreadProjection(threadId);
  let sent = 0;
  /** Sends on the thread's current pick, as the composer does, unless told otherwise. */
  const send = (
    text: string,
    options: {
      readonly modelSelection?: ModelSelection;
      readonly freshContext?: boolean;
      readonly wait?: boolean;
      readonly queue?: boolean;
    } = {},
  ) =>
    Effect.gen(function* () {
      sent += 1;
      const { thread } = yield* orchestrator.getThreadProjection(threadId);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`command:${key}:send:${sent}`),
        threadId,
        messageId: MessageId.make(`message:${key}:${sent}`),
        text,
        attachments: [],
        modelSelection: options.modelSelection ?? thread.modelSelection,
        ...(options.freshContext === undefined ? {} : { freshContext: options.freshContext }),
        deliveryIntent: "auto",
        dispatchMode:
          options.queue === true ? { type: "queue_after_active" } : { type: "start_immediately" },
      });
      if (options.wait === false) return;
      yield* worker.drain();
      yield* waitForIdle(threadId);
    });
  /** Binds with the history the thread has now, as a fresh export would give. */
  const bind = (ifLastRun: number, sessionId = MIGRATED_SESSION) =>
    Effect.gen(function* () {
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      return yield* orchestrator.dispatch({
        type: "thread.limbase.bind",
        commandId: CommandId.make(`command:${key}:bind:${ifLastRun}:${sessionId}`),
        threadId,
        providerInstanceId: LIMBASE,
        limbaseThreadId: LIMBASE_THREAD,
        sessionId,
        ifLastRun,
        ifHistory: LimbaseMigration.historyDigest(runs),
      });
    });
  const unbind = (name: string) =>
    orchestrator.dispatch({
      type: "thread.limbase.unbind",
      commandId: CommandId.make(`command:${key}:unbind:${name}`),
      threadId,
    });
  return { threadId, send, bind, unbind, projection };
});

const setup = (
  key: string,
  hold?: { readonly ordinal: number; readonly instanceId: ProviderInstanceId },
) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(`limbase-migration-${key}`);
    const turns = yield* Ref.make<ReadonlyArray<Turn>>([]);
    const injected = yield* Ref.make(0);
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const holdFor = (instanceId: ProviderInstanceId) =>
      hold !== undefined && hold.instanceId === instanceId
        ? { hold: { ordinal: hold.ordinal, started, release } }
        : {};
    const adapters = [
      fakeAdapter({
        instanceId: PLAIN.instanceId,
        driver: CLAUDE,
        turns,
        injected,
        ...holdFor(PLAIN.instanceId),
      }),
      fakeAdapter({ instanceId: LIMBASE, driver: CLAUDE, turns, injected, ...holdFor(LIMBASE) }),
      fakeAdapter({
        instanceId: CODEX_SELECTION.instanceId,
        driver: CODEX,
        turns,
        injected,
        ...holdFor(CODEX_SELECTION.instanceId),
      }),
      fakeAdapter({ instanceId: PI_SELECTION.instanceId, driver: PI, turns, injected }),
    ];
    return { cwd, turns, injected, started, release, layer: harness(key, cwd, adapters) };
  });

const handoffMarker = "Context handoff";

describe("Limbase migration bind", () => {
  it.live("runs the next prompt on the migrated session with no handoff of the runs it holds", () =>
    Effect.gen(function* () {
      const env = yield* setup("bind");
      yield* Effect.gen(function* () {
        const thread = yield* scenario("bind", env.cwd);
        yield* thread.send("one");
        yield* thread.send("two");
        yield* thread.send("three");
        const before = yield* thread.projection();
        const original = before.providerThreads.find(
          (row) => row.id === before.thread.activeProviderThreadId,
        )!;

        yield* thread.bind(3);
        const bound = yield* thread.projection();
        const row = bound.providerThreads.find(
          (candidate) => candidate.id === bound.thread.activeProviderThreadId,
        )!;
        assert.notEqual(row.id, original.id);
        assert.equal(row.providerInstanceId, LIMBASE);
        assert.equal(row.nativeThreadRef?.nativeId, MIGRATED_SESSION);
        assert.deepEqual(row.nativeMetadata, {
          limbaseThreadId: LIMBASE_THREAD,
          limbaseMigratedThroughRunOrdinal: 3,
          limbaseMigratedFromProviderThreadId: original.id,
        });
        // The original row is exactly as it was; the model and its options are kept.
        assert.deepEqual(
          bound.providerThreads.find((candidate) => candidate.id === original.id),
          original,
        );
        assert.deepEqual(bound.thread.modelSelection, { ...PLAIN, instanceId: LIMBASE });
        assert.equal(bound.thread.providerInstanceId, LIMBASE);

        yield* thread.send("four");
        const after = yield* thread.projection();
        const fourth = (yield* Ref.get(env.turns)).at(-1)!;
        assert.deepEqual(fourth, {
          instanceId: LIMBASE,
          providerThreadId: row.id,
          nativeThreadId: MIGRATED_SESSION,
          text: "four",
          ordinal: 4,
        });
        assert.equal(after.runs.at(-1)?.providerInstanceId, LIMBASE);
        assert.equal(after.runs.at(-1)?.providerThreadId, row.id);
        assert.lengthOf(after.contextHandoffs, 0);
        assert.equal(yield* Ref.get(env.injected), 0);
        // Only the bound row exists on the Limbase instance: no second Limbase thread was made.
        assert.lengthOf(
          after.providerThreads.filter((candidate) => candidate.providerInstanceId === LIMBASE),
          1,
        );

        // An ordinary switch later on still hands off what the target has not seen.
        yield* thread.send("five", { modelSelection: CODEX_SELECTION });
        const switched = yield* thread.projection();
        assert.lengthOf(switched.contextHandoffs, 1);
        assert.deepEqual(switched.contextHandoffs[0]!.coveredRunOrdinals, { from: 1, to: 4 });
        const fifth = (yield* Ref.get(env.turns)).at(-1)!;
        assert.equal(fifth.instanceId, CODEX_SELECTION.instanceId);
        // Codex takes the handoff as injected history, or inline when it cannot.
        assert.isTrue((yield* Ref.get(env.injected)) > 0 || fifth.text.includes(handoffMarker));
      }).pipe(Effect.provide(env.layer));
    }),
  );

  it.live("keeps the migrated session after the original one compacted the runs it holds", () =>
    Effect.gen(function* () {
      const env = yield* setup("compacted");
      yield* Effect.gen(function* () {
        const thread = yield* scenario("compacted", env.cwd);
        yield* thread.send("one");
        yield* thread.send(COMPACTING_PROMPT);
        yield* thread.bind(2);
        const bound = yield* thread.projection();
        const row = bound.providerThreads.find(
          (candidate) => candidate.id === bound.thread.activeProviderThreadId,
        )!;
        assert.equal(row.nativeThreadRef?.nativeId, MIGRATED_SESSION);

        yield* thread.send("three", { modelSelection: CODEX_SELECTION });
        yield* thread.send("four", { modelSelection: bound.thread.modelSelection });
        assert.deepEqual((yield* Ref.get(env.turns)).at(-1), {
          instanceId: LIMBASE,
          providerThreadId: row.id,
          nativeThreadId: MIGRATED_SESSION,
          text: "four",
          ordinal: 4,
        });
      }).pipe(Effect.provide(env.layer));
    }),
  );

  it.live("unbinds back to the original session and its instance", () =>
    Effect.gen(function* () {
      const env = yield* setup("unbind");
      yield* Effect.gen(function* () {
        const thread = yield* scenario("unbind", env.cwd);
        yield* thread.send("one");
        yield* thread.send("two");
        const before = yield* thread.projection();
        const original = before.providerThreads.find(
          (row) => row.id === before.thread.activeProviderThreadId,
        )!;
        yield* thread.bind(2);
        yield* thread.send("three on limbase");

        yield* thread.unbind("first");
        const unbound = yield* thread.projection();
        assert.equal(unbound.thread.activeProviderThreadId, original.id);
        assert.deepEqual(unbound.thread.modelSelection, PLAIN);
        assert.deepEqual(
          unbound.providerThreads.find((candidate) => candidate.id === original.id),
          original,
        );

        yield* thread.send("four back home");
        const after = yield* thread.projection();
        const fourth = (yield* Ref.get(env.turns)).at(-1)!;
        assert.equal(fourth.instanceId, PLAIN.instanceId);
        assert.equal(fourth.providerThreadId, original.id);
        assert.equal(fourth.nativeThreadId, original.nativeThreadRef?.nativeId ?? null);
        assert.equal(after.runs.at(-1)?.providerInstanceId, PLAIN.instanceId);
        assert.equal(after.runs.at(-1)?.providerThreadId, original.id);

        const again = yield* Effect.result(thread.unbind("second"));
        assert.isTrue(again._tag === "Failure");
      }).pipe(Effect.provide(env.layer));
    }),
  );

  it.live(
    "keeps the bound row for runs queued behind its first run after a fresh-context run",
    () =>
      Effect.gen(function* () {
        const env = yield* setup("fresh", { ordinal: 4, instanceId: LIMBASE });
        yield* Effect.gen(function* () {
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const thread = yield* scenario("fresh", env.cwd);
          yield* thread.send("one");
          yield* thread.send("two, fresh", { freshContext: true });
          yield* thread.send("three");
          yield* thread.bind(3);
          const rowId = (yield* thread.projection()).thread.activeProviderThreadId;

          // The effect worker runs the held turn; draining here would wait on it.
          yield* thread.send("four", { wait: false });
          yield* Deferred.await(env.started);
          // Queued behind the bound row's first run, so it starts through the queue.
          yield* thread.send("five", { wait: false });
          assert.equal((yield* thread.projection()).runs.at(-1)?.status, "queued");
          yield* Deferred.succeed(env.release, undefined);
          yield* worker.drain();
          yield* waitForIdle(thread.threadId);

          const after = yield* thread.projection();
          assert.deepEqual(
            after.runs.slice(-2).map((run) => [run.status, run.providerThreadId]),
            [
              ["completed", rowId],
              ["completed", rowId],
            ],
          );
          assert.lengthOf(
            after.providerThreads.filter((candidate) => candidate.providerInstanceId === LIMBASE),
            1,
          );
          assert.deepEqual(
            (yield* Ref.get(env.turns)).slice(-2).map((turn) => [turn.text, turn.nativeThreadId]),
            [
              ["four", MIGRATED_SESSION],
              ["five", MIGRATED_SESSION],
            ],
          );
          assert.lengthOf(after.contextHandoffs, 0);
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.live.each(["plain", "after a fresh-context run"] as const)(
    "hands a bound row only the runs after the migration when the thread switches back to it (%s)",
    (history) =>
      Effect.gen(function* () {
        const key = history === "plain" ? "switch-back" : "switch-back-fresh";
        const env = yield* setup(key);
        yield* Effect.gen(function* () {
          const thread = yield* scenario(key, env.cwd);
          yield* thread.send("one");
          yield* thread.send("two", { freshContext: history !== "plain" });
          yield* thread.send("three");
          yield* thread.bind(3);
          const rowId = (yield* thread.projection()).thread.activeProviderThreadId;
          // A stale picker sends on Codex before the bound row has run anything.
          yield* thread.send("four", { modelSelection: CODEX_SELECTION });
          yield* thread.send("five", { modelSelection: { ...PLAIN, instanceId: LIMBASE } });
          const after = yield* thread.projection();
          assert.equal(after.runs.at(-1)?.providerThreadId, rowId);
          // No second row, so no second Limbase thread, on the Limbase instance.
          assert.lengthOf(
            after.providerThreads.filter((candidate) => candidate.providerInstanceId === LIMBASE),
            1,
          );
          assert.equal((yield* Ref.get(env.turns)).at(-1)?.nativeThreadId, MIGRATED_SESSION);
          const toBound = after.contextHandoffs.filter(
            (handoff) => handoff.toProviderThreadId === rowId,
          );
          assert.deepEqual(
            toBound.map((handoff) => handoff.coveredRunOrdinals),
            [{ from: 4, to: 4 }],
          );
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.live(
    "hands each provider the runs it has not seen, through the queue and an immediate switch",
    () =>
      Effect.gen(function* () {
        const env = yield* setup("handoff-floors", {
          ordinal: 3,
          instanceId: CODEX_SELECTION.instanceId,
        });
        yield* Effect.gen(function* () {
          const thread = yield* scenario("handoff-floors", env.cwd);
          yield* thread.send("one");
          yield* thread.send("two", { modelSelection: CODEX_SELECTION });
          // Run 3 holds on Codex, so run 4 on Claude starts through the queue.
          yield* thread.send("three", { modelSelection: CODEX_SELECTION, wait: false });
          yield* Deferred.await(env.started);
          yield* thread.send("four", { modelSelection: PLAIN, wait: false });
          assert.equal((yield* thread.projection()).runs.at(-1)?.status, "queued");
          yield* Deferred.succeed(env.release, undefined);
          yield* waitForIdle(thread.threadId);
          // An immediate switch back to Codex, which has seen runs 2 and 3.
          yield* thread.send("five", { modelSelection: CODEX_SELECTION });
          const after = yield* thread.projection();
          assert.deepEqual(
            after.runs.map((run) => [run.ordinal, run.status, run.providerInstanceId]),
            [
              [1, "completed", PLAIN.instanceId],
              [2, "completed", CODEX_SELECTION.instanceId],
              [3, "completed", CODEX_SELECTION.instanceId],
              [4, "completed", PLAIN.instanceId],
              [5, "completed", CODEX_SELECTION.instanceId],
            ],
          );
          const ordinalOf = new Map(after.runs.map((run) => [run.id, run.ordinal]));
          assert.deepEqual(
            after.contextHandoffs
              .map((handoff) => [ordinalOf.get(handoff.targetRunId), handoff.coveredRunOrdinals])
              .toSorted((left, right) => Number(left[0]) - Number(right[0])),
            [
              [2, { from: 1, to: 1 }],
              [4, { from: 2, to: 3 }],
              [5, { from: 4, to: 4 }],
            ],
          );
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.live("refuses, and changes nothing, when a run came after the export", () =>
    Effect.gen(function* () {
      const env = yield* setup("stale");
      yield* Effect.gen(function* () {
        const thread = yield* scenario("stale", env.cwd);
        yield* thread.send("one");
        yield* thread.send("two");
        const before = yield* thread.projection();
        const refused = yield* Effect.result(thread.bind(1));
        assert.isTrue(refused._tag === "Failure");
        if (refused._tag === "Failure") {
          assert.include(String((refused.failure as { cause?: unknown }).cause), "not 1");
        }
        const after = yield* thread.projection();
        assert.deepEqual(after.thread, before.thread);
        assert.deepEqual(after.providerThreads, before.providerThreads);
      }).pipe(Effect.provide(env.layer));
    }),
  );

  it.live("refuses, and changes nothing, while a run is in progress", () =>
    Effect.gen(function* () {
      const env = yield* setup("busy", { ordinal: 2, instanceId: PLAIN.instanceId });
      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const thread = yield* scenario("busy", env.cwd);
        yield* thread.send("one");
        yield* thread.send("two", { wait: false });
        yield* worker.drain();
        yield* Deferred.await(env.started);
        const before = yield* thread.projection();
        assert.equal(before.runs.at(-1)?.status, "running");
        const refused = yield* Effect.result(thread.bind(2));
        assert.isTrue(refused._tag === "Failure");
        const after = yield* thread.projection();
        assert.deepEqual(after.thread, before.thread);
        assert.deepEqual(after.providerThreads, before.providerThreads);
        yield* Deferred.succeed(env.release, undefined);
        yield* waitForIdle(thread.threadId);
      }).pipe(Effect.provide(env.layer));
    }),
  );
});

const responseText = (response: HttpServerResponse.HttpServerResponse) =>
  response.body._tag === "Uint8Array" ? new TextDecoder().decode(response.body.body) : "";

const responseJson = (response: HttpServerResponse.HttpServerResponse) =>
  JSON.parse(responseText(response));

const routeLayer = <A, E, R>(
  env: { readonly layer: ReturnType<typeof harness> },
  settings: Layer.Layer<A, E, R>,
) =>
  Layer.mergeAll(
    env.layer,
    SqlitePersistence.layerMemory,
    ProjectStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
    settings,
    NodeCrypto.layer,
  );

const writeFile = Effect.fn("LimbaseMigrationTest.writeFile")(function* (
  file: string,
  text: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
  yield* fileSystem.writeFileString(file, text);
  return file;
});

describe("Limbase migration bind route", () => {
  it.live("refuses a session id another row already holds, or whose file exists", () =>
    Effect.gen(function* () {
      const env = yield* setup("route");
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const claudeHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "lh336-claude-" });
      const settings = ServerSettings.layerTest({
        providerInstances: {
          [LIMBASE]: {
            driver: CLAUDE,
            config: { limbaseHome: "/unused/limbase-home", homePath: claudeHome },
          },
        },
      });
      yield* Effect.gen(function* () {
        const other = yield* scenario("route-other", env.cwd);
        const thread = yield* scenario("route", env.cwd);
        yield* other.send("one");
        yield* thread.send("one");
        const nativeOf = (projection: OrchestrationV2ThreadProjection) =>
          projection.providerThreads[0]!.nativeThreadRef!.nativeId!;
        const otherSession = nativeOf(yield* other.projection());
        const before = yield* thread.projection();
        const ownSession = nativeOf(before);
        const bind = (sessionId: string) =>
          LimbaseMigrationRoute.bind({
            threadId: thread.threadId,
            limbaseThreadId: LIMBASE_THREAD,
            sessionId,
            ifLastRun: 1,
            ifHistory: LimbaseMigration.historyDigest(before.runs),
          });

        for (const [sessionId, reason] of [
          [otherSession, `already belongs to thread ${other.threadId}`],
          [ownSession, `already belongs to thread ${thread.threadId}`],
        ] as const) {
          const response = yield* bind(sessionId);
          assert.equal(response.status, 409);
          assert.include(responseText(response), reason);
        }
        const onDisk = "00000000-0000-4000-8000-00000000f11e";
        yield* fileSystem.makeDirectory(path.join(claudeHome, "projects", "-work"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(claudeHome, "projects", "-work", `${onDisk}.jsonl`),
          "{}\n",
        );
        const fileRefusal = yield* bind(onDisk);
        assert.equal(fileRefusal.status, 409);
        assert.include(responseText(fileRefusal), "already has a file");

        const after = yield* thread.projection();
        assert.deepEqual(after.thread, before.thread);
        assert.deepEqual(after.providerThreads, before.providerThreads);
        assert.deepEqual(
          (yield* other.projection()).providerThreads[0]?.appThreadId,
          other.threadId,
        );

        const ids = () =>
          LimbaseMigrationRoute.readLimbaseIds({ threadId: thread.threadId }).pipe(
            Effect.map((response) => JSON.parse(responseText(response))),
          );
        assert.isNull(yield* ids());

        const bound = yield* bind(MIGRATED_SESSION);
        assert.equal(bound.status, 200, responseText(bound));
        const result = yield* thread.projection();
        assert.equal(
          result.providerThreads.find((row) => row.id === result.thread.activeProviderThreadId)
            ?.nativeThreadRef?.nativeId,
          MIGRATED_SESSION,
        );
        assert.deepEqual(yield* ids(), {
          providerThreadId: JSON.parse(responseText(bound)).activeProviderThreadId,
          limbaseThreadId: LIMBASE_THREAD,
        });

        yield* thread.unbind("route");
        assert.isNull(yield* ids());
      }).pipe(Effect.provide(routeLayer(env, settings)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const OTHER_CODEX_ID = "00000000-0000-4000-8000-0000000000aa";

describe("Limbase migration export-manifest on Codex", () => {
  it.live("finds a Codex thread's rollout in sessions or archived_sessions, and refuses two", () =>
    Effect.gen(function* () {
      const env = yield* setup("codex-export");
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const codexHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-codex-home-" });
      const settings = ServerSettings.layerTest({
        providerInstances: {
          [CODEX_SELECTION.instanceId]: { driver: CODEX, config: { homePath: codexHome } },
        },
      });
      yield* Effect.gen(function* () {
        const thread = yield* scenario("codex-export", env.cwd, CODEX_SELECTION);
        yield* thread.send("one");
        const codexThreadId = codexThreadIdOf(thread.threadId);
        const exported = LimbaseMigrationRoute.exportManifest(thread.threadId);
        const rolloutPath = exported.pipe(
          Effect.map((response) => {
            assert.equal(response.status, 200, responseText(response));
            const manifest = LimbaseMigration.ThreadManifest.make(responseJson(response));
            const session = manifest.sessions.find((entry) => entry.sessionId === codexThreadId);
            assert.isDefined(session);
            return session?.path;
          }),
        );
        const rollout = (relative: string, firstLine = "{}") =>
          writeFile(path.join(codexHome, relative), `${firstLine}\n`);

        assert.isNull(yield* rolloutPath, "no rollout on disk");

        const archived = yield* rollout(
          `archived_sessions/rollout-2026-12-01T10-00-00-${codexThreadId}.jsonl`,
        );
        assert.equal(yield* rolloutPath, archived);
        yield* fileSystem.remove(archived);

        const live = yield* rollout(
          `sessions/2026/12/01/rollout-2026-12-01T10-00-00-${codexThreadId}.jsonl.zst`,
        );
        assert.equal(yield* rolloutPath, live);

        const rewound = yield* rollout(
          `sessions/2026/12/02/rollout-2026-12-02T10-00-00-${codexThreadId}_${OTHER_CODEX_ID}.jsonl`,
        );
        const ambiguous = yield* exported;
        assert.equal(ambiguous.status, 409);
        const refusal = responseJson(ambiguous);
        assert.equal(refusal.code, LimbaseMigrationRoute.AMBIGUOUS_CODEX_ROLLOUT);
        assert.include(refusal.error, live);
        assert.include(refusal.error, rewound);
        yield* fileSystem.remove(live);
        yield* fileSystem.remove(rewound);

        const named = yield* rollout(
          `sessions/2026/12/03/rollout-2026-12-03T10-00-00-${OTHER_CODEX_ID}.jsonl`,
          JSON.stringify({ type: "session_meta", payload: { id: codexThreadId } }),
        );
        assert.equal(yield* rolloutPath, named, "found by session_meta when no name matches");
      }).pipe(Effect.provide(routeLayer(env, settings)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("finds the rollout under the instance's CODEX_HOME when only a shadow home is set", () =>
    Effect.gen(function* () {
      const env = yield* setup("codex-export-env-home");
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const codexHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-codex-home-" });
      const shadowHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-codex-shadow-" });
      const settings = ServerSettings.layerTest({
        providerInstances: {
          [CODEX_SELECTION.instanceId]: {
            driver: CODEX,
            config: { shadowHomePath: shadowHome },
            environment: [{ name: "CODEX_HOME", value: codexHome, sensitive: false }],
          },
        },
      });
      yield* Effect.gen(function* () {
        const thread = yield* scenario("codex-export-env-home", env.cwd, CODEX_SELECTION);
        yield* thread.send("one");
        const codexThreadId = codexThreadIdOf(thread.threadId);
        const rollout = yield* writeFile(
          path.join(
            codexHome,
            `sessions/2026/12/01/rollout-2026-12-01T10-00-00-${codexThreadId}.jsonl`,
          ),
          "{}\n",
        );
        const response = yield* LimbaseMigrationRoute.exportManifest(thread.threadId);
        assert.equal(response.status, 200, responseText(response));
        const manifest = LimbaseMigration.ThreadManifest.make(responseJson(response));
        const session = manifest.sessions.find((entry) => entry.sessionId === codexThreadId);
        assert.equal(session?.path, rollout);
      }).pipe(Effect.provide(routeLayer(env, settings)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const PI_PLAIN = ProviderInstanceId.make("pi-plain");
const piSettings = ServerSettings.layerTest({
  providerInstances: {
    [PI_SELECTION.instanceId]: {
      driver: PI,
      enabled: true,
      environment: [{ name: "MEMBASE_HOME", value: "/unused/membase-home", sensitive: false }],
    },
    [PI_PLAIN]: { driver: PI, enabled: true },
  },
});

const piSessionLines = (header: Record<string, unknown>) =>
  `${JSON.stringify({ version: 3, id: "seed", timestamp: "2026-12-01T00:00:00.000Z", ...header })}\n${JSON.stringify({ type: "message", id: "m1" })}\n`;

const seed = Effect.fn("LimbaseMigrationTest.seed")(function* (
  name: string,
  header: Record<string, unknown>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pi-seed-" }),
  );
  return yield* writeFile(path.join(folder, name), piSessionLines(header));
});

type Scenario = Effect.Success<ReturnType<typeof scenario>>;

const piBind = (thread: Scenario, sessionFile: string, providerInstanceId?: ProviderInstanceId) =>
  Effect.gen(function* () {
    const { runs } = yield* thread.projection();
    return yield* LimbaseMigrationRoute.bind({
      threadId: thread.threadId,
      driver: "pi",
      limbaseThreadId: LIMBASE_THREAD,
      sessionId: sessionFile,
      ifLastRun: Math.max(...runs.map((run) => run.ordinal)),
      ifHistory: LimbaseMigration.historyDigest(runs),
      ...(providerInstanceId === undefined ? {} : { providerInstanceId }),
    });
  });

const activeRow = (projection: OrchestrationV2ThreadProjection) =>
  projection.providerThreads.find((row) => row.id === projection.thread.activeProviderThreadId);

describe("Limbase migration Pi bind route", () => {
  it.live("binds a Pi thread to a seeded session and its Limbase thread, then unbinds", () =>
    Effect.gen(function* () {
      const env = yield* setup("pi-bind");
      yield* Effect.gen(function* () {
        const thread = yield* scenario("pi-bind", env.cwd, PI_SELECTION);
        yield* thread.send("one");
        const before = yield* thread.projection();
        const original = activeRow(before)!;
        assert.equal(original.driver, PI);

        const manifest = LimbaseMigration.ThreadManifest.make(
          responseJson(yield* LimbaseMigrationRoute.exportManifest(thread.threadId)),
        );
        const sessionFile = yield* seed("seed.jsonl", { type: "session", cwd: env.cwd });
        const response = yield* LimbaseMigrationRoute.bind({
          threadId: thread.threadId,
          driver: "pi",
          limbaseThreadId: LIMBASE_THREAD,
          sessionId: sessionFile,
          ifLastRun: manifest.lastRunOrdinal,
          ifHistory: manifest.historyDigest,
        });
        assert.equal(response.status, 200, responseText(response));
        const rowId = IdAllocator.derive.providerThread({
          driver: PI,
          nativeThreadId: sessionFile,
        });
        assert.equal(responseJson(response).activeProviderThreadId, rowId);

        const bound = yield* thread.projection();
        const row = activeRow(bound)!;
        assert.equal(row.id, rowId);
        assert.equal(row.driver, PI);
        assert.equal(row.providerInstanceId, PI_SELECTION.instanceId);
        assert.isNull(row.providerSessionId);
        assert.equal(row.status, "not_loaded");
        assert.deepEqual(row.nativeThreadRef, {
          driver: PI,
          nativeId: sessionFile,
          strength: "strong",
        });
        assert.deepEqual(row.nativeMetadata, {
          limbaseThreadId: LIMBASE_THREAD,
          limbaseMigratedThroughRunOrdinal: 1,
          limbaseMigratedFromProviderThreadId: original.id,
        });
        const ids = LimbaseMigrationRoute.readLimbaseIds({ threadId: thread.threadId }).pipe(
          Effect.map(responseJson),
        );
        assert.deepEqual(yield* ids, { providerThreadId: rowId, limbaseThreadId: LIMBASE_THREAD });

        yield* thread.send("two");
        const after = yield* thread.projection();
        const second = (yield* Ref.get(env.turns)).at(-1)!;
        assert.deepEqual(second, {
          instanceId: PI_SELECTION.instanceId,
          providerThreadId: rowId,
          nativeThreadId: sessionFile,
          text: "two",
          ordinal: 2,
        });
        assert.lengthOf(after.contextHandoffs, 0, "the migrated session already holds run 1");
        assert.equal(yield* Ref.get(env.injected), 0);

        yield* thread.unbind("pi");
        const unbound = yield* thread.projection();
        assert.equal(unbound.thread.activeProviderThreadId, original.id);
        assert.deepEqual(
          unbound.providerThreads.find((candidate) => candidate.id === original.id),
          original,
        );
        assert.isNull(yield* ids);
      }).pipe(Effect.provide(routeLayer(env, piSettings)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("accepts a header naming the thread's cwd or its real path, not another link to it", () =>
    Effect.gen(function* () {
      const env = yield* setup("pi-symlink");
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pi-cwd-" }),
      );
      const real = path.join(root, "real");
      const link = path.join(root, "link");
      const otherLink = path.join(root, "other-link");
      yield* fileSystem.makeDirectory(real);
      yield* fileSystem.symlink(real, link);
      yield* fileSystem.symlink(real, otherLink);
      yield* Effect.gen(function* () {
        const thread = yield* scenario("pi-symlink", link, PI_SELECTION);
        yield* thread.send("one");

        const viaOtherLink = yield* piBind(
          thread,
          yield* seed("other-link.jsonl", { type: "session", cwd: otherLink }),
        );
        assert.equal(viaOtherLink.status, 409);
        assert.include(responseText(viaOtherLink), `names cwd ${otherLink}`);

        const viaLink = yield* piBind(
          thread,
          yield* seed("link.jsonl", { type: "session", cwd: link }),
        );
        assert.equal(viaLink.status, 200, responseText(viaLink));
        yield* thread.unbind("link");

        const viaReal = yield* piBind(
          thread,
          yield* seed("real.jsonl", { type: "session", cwd: real }),
        );
        assert.equal(viaReal.status, 200, responseText(viaReal));
      }).pipe(Effect.provide(routeLayer(env, piSettings)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "refuses, and changes nothing, when the seed or the instance cannot carry the thread",
    () =>
      Effect.gen(function* () {
        const env = yield* setup("pi-refusals");
        yield* Effect.gen(function* () {
          const settings = yield* ServerSettings.ServerSettingsService;
          const other = yield* scenario("pi-refusals-other", env.cwd, PI_SELECTION);
          const thread = yield* scenario("pi-refusals", env.cwd, PI_SELECTION);
          const claude = yield* scenario("pi-refusals-claude", env.cwd);
          const codex = yield* scenario("pi-refusals-codex", env.cwd, CODEX_SELECTION);
          for (const each of [other, thread, claude, codex]) yield* each.send("one");
          const header = { type: "session", cwd: env.cwd };
          const owned = yield* seed("owned.jsonl", header);
          const bindOther = yield* piBind(other, owned);
          assert.equal(bindOther.status, 200, responseText(bindOther));
          const ownedLink = `${owned}.link`;
          yield* (yield* FileSystem.FileSystem).symlink(owned, ownedLink);
          const good = yield* seed("good.jsonl", header);
          const before = yield* thread.projection();

          const refusals = [
            ["plain Pi instance", piBind(thread, good, PI_PLAIN), "sets no MEMBASE_HOME"],
            [
              "missing seed",
              piBind(thread, `${good}.missing`),
              `No session file at ${good}.missing`,
            ],
            [
              "empty seed",
              seed("empty.jsonl", {}).pipe(
                Effect.tap((file) => writeFile(file, "")),
                Effect.flatMap((file) => piBind(thread, file)),
              ),
              "does not start with a version 3 Pi session header",
            ],
            [
              "not a session header",
              seed("message.jsonl", { type: "message", cwd: env.cwd }).pipe(
                Effect.flatMap((file) => piBind(thread, file)),
              ),
              "does not start with a version 3 Pi session header",
            ],
            [
              "header without cwd",
              seed("no-cwd.jsonl", { type: "session" }).pipe(
                Effect.flatMap((file) => piBind(thread, file)),
              ),
              "does not start with a version 3 Pi session header",
            ],
            ...(
              [
                ["version 2 header", { version: 2 }],
                ["header without id", { id: undefined }],
                ["header with empty id", { id: "" }],
                ["header without timestamp", { timestamp: undefined }],
              ] as const
            ).map(
              ([name, fields]) =>
                [
                  name,
                  seed(`${name.replaceAll(" ", "-")}.jsonl`, { ...header, ...fields }).pipe(
                    Effect.flatMap((file) => piBind(thread, file)),
                  ),
                  "does not start with a version 3 Pi session header",
                ] as const,
            ),
            [
              "another cwd",
              seed("elsewhere.jsonl", { type: "session", cwd: "/elsewhere" }).pipe(
                Effect.flatMap((file) => piBind(thread, file)),
              ),
              "names cwd /elsewhere",
            ],
            ["owned seed", piBind(thread, owned), `already belongs to thread ${other.threadId}`],
            [
              "link to an owned seed",
              piBind(thread, ownedLink),
              `Session ${owned} already belongs to thread ${other.threadId}`,
            ],
            ["Claude thread", piBind(claude, good), "runs on claudeAgent, not pi"],
            ["Codex thread", piBind(codex, good), "runs on codex, not pi"],
            [
              "background compaction on",
              Effect.acquireUseRelease(
                settings.updateSettings({ backgroundCompactionEnabled: true }),
                () => piBind(thread, good),
                () => settings.updateSettings({ backgroundCompactionEnabled: false }),
              ),
              "Background compaction is on",
            ],
          ] as const;
          for (const [name, attempt, reason] of refusals) {
            const response = yield* attempt;
            assert.equal(response.status, 409, `${name}: ${responseText(response)}`);
            assert.include(responseText(response), reason, name);
          }
          const after = yield* thread.projection();
          assert.deepEqual(after.thread, before.thread);
          assert.deepEqual(after.providerThreads, before.providerThreads);

          const bound = yield* piBind(thread, good);
          assert.equal(bound.status, 200, responseText(bound));
        }).pipe(Effect.provide(routeLayer(env, piSettings)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
