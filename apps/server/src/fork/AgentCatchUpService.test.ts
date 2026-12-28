import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, EventId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { AgentCatchUp, AgentCatchUpEvent } from "@t3tools/contracts/fork/agentCatchUp";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { appThread, at, threadId, turnOf, type TurnSpec } from "./agentCatchUp.testkit.ts";
import { AgentCatchUpService, layer as layerCatchUp } from "./AgentCatchUpService.ts";

const ANSWER = JSON.stringify({
  glance: {
    goal: "Ship v2",
    progress: "Reads work",
    now: "Idle",
    next: "Writes",
    needsYou: "Pick",
  },
  decisions: [
    {
      subject: "Backfill",
      question: "Online or in a window?",
      whyItMatters: "4.2 waits",
      options: ["Online", "Window"],
      recommendation: "Online",
      consequence: null,
      sourceMessageIds: ["msg:work-reply", "msg:invented"],
    },
  ],
  fyis: [],
});

/** A stand-in for the model. It records what it was sent and answers what the test tells it to. */
class Model extends Context.Service<
  Model,
  {
    readonly asked: Array<{ readonly prompt: string; readonly modelSelection: ModelSelection }>;
    answer: Effect.Effect<string, TextGenerationError>;
  }
>()("t3/fork/AgentCatchUpService.test/Model") {}

const layerModel = Layer.sync(Model, () => Model.of({ asked: [], answer: Effect.succeed(ANSWER) }));
const layerTextGeneration = Layer.effect(
  TextGeneration.TextGeneration,
  Effect.map(Model, (model) =>
    TextGenerationOperations.fromRunner("Test", (request) =>
      Effect.suspend(() => {
        model.asked.push({ prompt: request.prompt, modelSelection: request.modelSelection });
        return model.answer;
      }).pipe(
        Effect.flatMap((reply) =>
          TextGenerationOperations.decodeJsonReply(request, "Claude", reply),
        ),
      ),
    ),
  ),
);

/** The provider the thread runs on, and what it lists. Its first check can still be under way. */
class Provider extends Context.Service<Provider, { models: string[]; checking: boolean }>()(
  "t3/fork/AgentCatchUpService.test/Provider",
) {}
const layerProvider = Layer.sync(Provider, () =>
  Provider.of({ models: ["claude-opus-5-6", "claude-haiku-5-5"], checking: false }),
);
const layerInstances = Layer.effect(
  ProviderInstanceRegistry.ProviderInstanceRegistry,
  Effect.gen(function* () {
    const empty = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const provider = yield* Provider;
    const { providerInstanceId: instanceId } = appThread;
    const snapshot = {
      isAwaitingFirstCheck: Effect.sync(() => provider.checking),
      getSnapshot: Effect.sync(() => ({
        models: provider.models.map((slug) => ({ slug, isCustom: false })),
      })),
    };
    const instance = { instanceId, snapshot } as unknown as ProviderInstance;
    return ProviderInstanceRegistry.ProviderInstanceRegistry.of({
      ...empty,
      getInstance: (id) => Effect.succeed(id === instanceId ? instance : undefined),
    });
  }),
).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty), Layer.provideMerge(layerProvider));

const layerDatabase = SqlitePersistence.layerMemory;
const layerCore = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(Layer.mergeAll(layerDatabase, NodeCrypto.layerDigest))),
  ProviderReplayHarness.layerWithRegistry(
    { name: "agent-catch-up" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
  layerTextGeneration.pipe(Layer.provideMerge(layerModel)),
  layerInstances,
  ServerSettings.layerTest(),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-catchup-test-" }),
).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);
const layerTest = (env: Record<string, string> = {}) =>
  layerCatchUp.pipe(
    Layer.provideMerge(layerCore),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );

const service = AgentCatchUpService;
const model = Model;
let events = 0;

/** Stores what happened, and tells the service unless it is `unheard`. */
const happen = (
  payloads: ReadonlyArray<
    Pick<OrchestrationV2DomainEvent, "type" | "payload"> & { readonly threadId?: ThreadId }
  >,
  options?: { readonly unheard: true },
) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const written = payloads.map(
      (event) =>
        ({
          threadId,
          occurredAt: appThread.createdAt,
          ...event,
          id: EventId.make(`event:${events++}`),
        }) as OrchestrationV2DomainEvent,
    );
    yield* sink.write({ commandId: CommandId.make(`seed:${events}`), events: written });
    if (options?.unheard) return;
    const catchUps = yield* service;
    for (const event of written) yield* catchUps.handle(event);
  });

const createThread = (overrides: Partial<OrchestrationV2AppThread> = {}) => {
  const thread = { ...appThread, ...overrides };
  return happen([{ type: "thread.created", threadId: thread.id, payload: thread }]);
};

let ordinal = 0;
const turnEvents = (spec: TurnSpec, inThread: ThreadId = threadId) => {
  const { run, messages } = turnOf(spec, ++ordinal, inThread);
  return [
    { type: "run.created" as const, payload: run, threadId: inThread },
    ...messages.map((payload) => ({
      type: "message.updated" as const,
      payload,
      threadId: inThread,
    })),
  ];
};

const request: TurnSpec = {
  id: "ask",
  time: "08:00",
  from: "person",
  text: "Move the orders to v2.",
  replyAt: "08:01",
  reply: "On it.",
};
const work: TurnSpec = {
  id: "work",
  time: "08:10",
  from: "schedule",
  text: "Report.",
  replyAt: "08:12",
  reply: "Reads work. Should I backfill online or in a window?",
};

/** Sets the time and lets a sweep, and what it starts, finish. */
const sweepAt = (time: string) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(at(time).epochMilliseconds);
    yield* (yield* service).sweep;
    yield* idle;
  });
/** Waits until nothing is being generated. */
const idle = Effect.gen(function* () {
  const catchUps = yield* service;
  yield* catchUps.subscribe.pipe(
    Stream.mapEffect(() => catchUps.list),
    Stream.takeUntil((all) => all.every(({ status }) => status !== "generating")),
    Stream.runDrain,
  );
});
const current = Effect.flatMap(service, (catchUps) => catchUps.get(threadId));
const askedCount = Effect.map(model, ({ asked }) => asked.length);

const fileOf = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return path.join(stateDir, "fork", "agent-catchup", `${encodeURIComponent(threadId)}.json`);
});

it.layer(Layer.empty)("AgentCatchUpService", (it) => {
  const test = <E>(
    name: string,
    effect: Effect.Effect<void, E, Layer.Success<ReturnType<typeof layerTest>> | Scope.Scope>,
    env?: Record<string, string>,
  ) => it.effect(name, () => effect.pipe(Effect.scoped, Effect.provide(layerTest(env))));

  test(
    "writes one once the user has been away for 25 minutes and something happened",
    Effect.gen(function* () {
      yield* createThread();
      yield* happen([...turnEvents(request), ...turnEvents(work)]);
      yield* sweepAt("08:24");
      assert.equal(yield* askedCount, 0);
      // Looking at the thread is not taking part in it.
      yield* happen([
        {
          type: "thread.visited",
          payload: { ...appThread, lastVisitedAt: at("08:24") },
        },
      ]);
      yield* sweepAt("08:25");
      const [asked] = (yield* model).asked;
      assert.include(asked!.prompt, "Should I backfill online or in a window?");
      assert.deepInclude(yield* current, {
        status: "ready",
        throughMessageId: MessageId.make("msg:work-reply"),
        lastHumanMessageId: MessageId.make("msg:ask"),
        lastHumanAt: "2026-05-12T08:00:00.000Z",
        model: asked!.modelSelection.model,
        error: null,
      });
      const { brief } = (yield* current)!;
      assert.deepEqual(brief?.decisions[0]?.sourceMessageIds, [MessageId.make("msg:work-reply")]);

      // Time alone is no news.
      yield* sweepAt("13:00");
      assert.equal(yield* askedCount, 1);
    }),
  );

  test(
    "waits for the provider's first check, then goes to a model it lists or to the thread's own",
    Effect.gen(function* () {
      const provider = yield* Provider;
      const { asked } = yield* model;
      provider.checking = true;
      yield* createThread();
      yield* happen([...turnEvents(request), ...turnEvents(work)]);
      yield* sweepAt("08:25");
      assert.isEmpty(asked);
      provider.checking = false;
      yield* sweepAt("08:26");
      assert.equal(asked[0]!.modelSelection.model, "claude-haiku-5-5");

      // The model the thread ran on is gone from the list, so nothing shows who hosted it.
      provider.models = ["claude-haiku-5-5"];
      yield* (yield* service).refresh(threadId);
      yield* idle;
      assert.equal(asked[1]!.modelSelection.model, "claude-opus-5-6");
    }),
  );

  test(
    "is not put off by what others write, and writes another one a full wait later",
    Effect.gen(function* () {
      yield* createThread();
      yield* happen(turnEvents(request));
      for (const [index, from] of (
        ["peer", "schedule", "notice", "unknown", "answeredByAgent"] as const
      ).entries()) {
        const time = `08:${18 + index}`;
        yield* happen(
          turnEvents({
            id: from,
            time,
            from,
            text: "Hello",
            replyAt: time,
            reply: `Heard ${from}`,
          }),
        );
      }
      yield* sweepAt("08:25");
      assert.equal((yield* current)?.lastHumanAt, "2026-05-12T08:00:00.000Z");
      assert.equal(yield* askedCount, 1);

      yield* happen(turnEvents({ ...work, time: "08:30", replyAt: "08:31" }));
      yield* sweepAt("08:49");
      assert.equal(yield* askedCount, 1);
      yield* sweepAt("08:50");
      assert.equal(yield* askedCount, 2);
      assert.equal((yield* current)?.throughMessageId, "msg:work-reply");
    }),
  );

  it.effect.each([
    ["is not pinned", { pinnedAt: null }],
    ["is not tagged", { tags: [] }],
    ["is settled", { settledOverride: "settled" }],
  ] as const)("leaves a thread alone that %s", ([, overrides]) =>
    Effect.gen(function* () {
      yield* createThread(overrides);
      yield* happen([...turnEvents(request), ...turnEvents(work)]);
      yield* sweepAt("12:00");
      assert.equal(yield* askedCount, 0);
      assert.isTrue((yield* Effect.exit((yield* service).refresh(threadId)))._tag === "Failure");
    }).pipe(Effect.scoped, Effect.provide(layerTest())),
  );

  test(
    "drops the catch-up when the thread stops being an agent",
    Effect.gen(function* () {
      yield* createThread();
      yield* happen([...turnEvents(request), ...turnEvents(work)]);
      yield* sweepAt("08:25");
      yield* happen([{ type: "thread.tags-updated", payload: { ...appThread, tags: [] } }]);
      assert.isNull(yield* current);
      assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(yield* fileOf));
    }),
  );

  test(
    "is discarded, half-written or done, when the user writes again",
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const stand = yield* model;
      yield* createThread();
      yield* happen([...turnEvents(request), ...turnEvents(work)]);
      const [started, stopped] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      stand.answer = Deferred.succeed(started, void 0).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(stopped, void 0)),
      );
      yield* TestClock.setTime(at("08:25").epochMilliseconds);
      yield* (yield* service).sweep;
      yield* Deferred.await(started);
      assert.equal((yield* current)?.status, "generating");
      const followUp = { ...request, text: "Unrelated: rename the repo.", reply: "Renamed." };
      yield* happen(turnEvents({ ...followUp, id: "back", time: "08:26", replyAt: "08:27" }));
      yield* Deferred.await(stopped);
      assert.isNull(yield* current);

      stand.answer = Effect.succeed(ANSWER);
      yield* sweepAt("08:51");
      assert.equal((yield* current)?.lastHumanMessageId, "msg:back");
      yield* happen(turnEvents({ ...followUp, id: "again", time: "09:00", replyAt: "09:01" }));
      assert.isNull(yield* current);
      // The question it left open is looked at again next time.
      const stored = JSON.parse(yield* fileSystem.readFileString(yield* fileOf));
      assert.deepEqual(stored.carriedMessageIds, ["msg:work-reply"]);
      assert.isNull(stored.catchUp);
    }),
  );

  test(
    "does not keep one that the user's return overtook unheard",
    Effect.gen(function* () {
      const stand = yield* model;
      const services = yield* Effect.context<AgentCatchUpService | EventSink.EventSinkV2>();
      yield* createThread();
      yield* happen([...turnEvents(request), ...turnEvents(work)]);
      stand.answer = happen(
        turnEvents({ ...request, id: "back", time: "08:25", replyAt: "08:26" }),
        { unheard: true },
      ).pipe(Effect.as(ANSWER), Effect.orDie, Effect.provide(services));
      yield* sweepAt("08:25");
      assert.equal(yield* askedCount, 1);
      assert.isNull(yield* current);
    }),
  );

  test(
    "is dropped by a rewind, which pays for no new one by itself",
    Effect.gen(function* () {
      yield* createThread();
      yield* happen([...turnEvents(request), ...turnEvents(work)]);
      const later = turnEvents({ ...work, id: "later", time: "08:14", replyAt: "08:15" });
      yield* happen(later);
      yield* sweepAt("08:25");
      assert.equal(yield* askedCount, 1);

      yield* TestClock.setTime(at("08:40").epochMilliseconds);
      const run = later[0]!.payload;
      yield* happen([{ type: "run.updated", payload: { ...run, status: "rolled_back" } as never }]);
      assert.isNull(yield* current);
      yield* sweepAt("11:00");
      assert.equal(yield* askedCount, 1);

      yield* (yield* service).refresh(threadId);
      yield* idle;
      assert.equal((yield* current)?.throughMessageId, "msg:work-reply");
      assert.notInclude((yield* model).asked[1]!.prompt, "[m:msg:later-reply]");
    }),
  );

  test(
    "says why it failed, keeps the last brief, and tries again only on news or on request",
    Effect.gen(function* () {
      const stand = yield* model;
      yield* createThread();
      yield* happen([...turnEvents(request), ...turnEvents(work)]);
      stand.answer = Effect.fail(
        new TextGenerationError({
          operation: "generateAgentCatchUp",
          detail: "Usage limit reached.",
        }),
      );
      yield* sweepAt("08:25");
      assert.deepInclude(yield* current, {
        status: "unavailable",
        error: "The catch-up could not be written.",
        brief: null,
      });
      yield* sweepAt("12:00");
      assert.equal(yield* askedCount, 1);

      stand.answer = Effect.succeed(ANSWER);
      assert.equal((yield* (yield* service).refresh(threadId)).status, "generating");
      yield* idle;
      assert.equal((yield* current)?.status, "ready");

      stand.answer = Effect.succeed("no json here");
      yield* (yield* service).refresh(threadId);
      yield* idle;
      const failed = yield* current;
      assert.equal(failed?.status, "unavailable");
      assert.equal(failed?.brief?.glance.goal, "Ship v2");
    }),
  );

  test(
    "keeps a provider's diagnostics out of what it shows, stores and logs",
    Effect.suspend(() => {
      const secrets = ["SYNTHETIC_SECRET_TOKEN_9f8e7d", "/private/test-only/cred.key"];
      const diagnostics = `Codex CLI command failed: 401\nkey ${secrets[0]}\nread ${secrets.join(" from ")}`;
      const failWith = (detail: string) =>
        Effect.fail(
          new TextGenerationError({
            operation: "generateAgentCatchUp",
            detail,
            cause: new Error(diagnostics),
          }),
        );
      const logs: Array<{ readonly message: unknown; readonly cause: Cause.Cause<unknown> }> = [];
      const logger = Logger.make(({ message, cause }) => void logs.push({ message, cause }));
      return Effect.gen(function* () {
        const catchUps = yield* service;
        const stand = yield* model;
        const sql = yield* SqlClient.SqlClient;
        const settings = yield* ServerSettings.ServerSettingsService;
        const fileSystem = yield* FileSystem.FileSystem;
        yield* createThread();
        yield* happen([...turnEvents(request), ...turnEvents(work)]);

        const expectFailure = Effect.fnUntraced(function* (
          answer: typeof stand.answer,
          reason: string,
          error: string,
          [warning, errorTag] = ["agent catch-up not written", "TextGenerationError"],
        ) {
          stand.answer = answer;
          logs.length = 0;
          const seen = yield* catchUps.subscribe.pipe(
            Stream.tap((event) =>
              event.type === "snapshot" ? catchUps.refresh(threadId) : Effect.void,
            ),
            Stream.takeUntil(
              (event) => event.type === "updated" && event.catchUp.status === "unavailable",
            ),
            Stream.runCollect,
          );
          const stored = yield* fileSystem.readFileString(yield* fileOf);
          const listed = yield* catchUps.list;
          assert.deepEqual(seen.at(-1), { type: "updated", catchUp: listed[0]! });
          assert.equal((yield* current)?.error, error);
          assert.equal(listed[0]?.error, error);
          assert.equal(JSON.parse(stored).catchUp.error, error);
          assert.deepEqual(logs, [
            { message: [warning, { threadId, reason, errorTag }], cause: Cause.empty },
          ]);
          for (const secret of secrets) {
            assert.notInclude(JSON.stringify([seen, listed, stored, logs]), secret);
          }
        });

        const unknown = "The catch-up could not be written.";
        for (const detail of [
          diagnostics,
          // Words that T3 Code uses itself count only when they are the whole detail.
          `${diagnostics}\nCodex CLI request timed out.`,
          "Codex CLI command failed: fixture returned invalid structured output.",
        ]) {
          yield* expectFailure(failWith(detail), "unknown", unknown);
        }
        const unlisted =
          "This agent's provider does not list its model right now, and T3 Code sends the conversation to no other.";
        yield* expectFailure(failWith(unlisted), "model-not-listed", unlisted);
        yield* expectFailure(
          failWith(
            `Codex does not list ${secrets[0]} now, and T3 Code sends the conversation to no other model.`,
          ),
          "model-not-listed",
          unlisted,
        );
        const unavailable =
          "This agent's own model cannot write a catch-up right now, and T3 Code sends the conversation nowhere else.";
        yield* expectFailure(failWith(unavailable), "model-unavailable", unavailable);
        const timedOut = "Writing the catch-up timed out.";
        for (const detail of [
          "Claude CLI request timed out.",
          "The ACP agent did not answer in time.",
          "OpenCode did not finish generating in time.",
        ]) {
          yield* expectFailure(failWith(detail), "timed-out", timedOut);
        }
        yield* expectFailure(
          TestClock.adjust("90 seconds").pipe(Effect.andThen(Effect.never)),
          "timed-out",
          timedOut,
        );
        const unreadable = "The model returned a catch-up T3 Code could not read.";
        for (const detail of [
          "Claude CLI returned unexpected output format.",
          "Codex returned invalid structured output.",
          "The ACP agent returned no text.",
          "OpenCode returned empty output.",
        ]) {
          yield* expectFailure(failWith(detail), "invalid-output", unreadable);
        }
        yield* expectFailure(
          Effect.succeed(`{"glance": ${JSON.stringify(diagnostics)}}`),
          "invalid-output",
          unreadable,
        );
        yield* settings.updateSettings({
          providerInstances: {
            [appThread.providerInstanceId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: false,
            },
          },
        });
        yield* expectFailure(
          failWith(diagnostics),
          "provider-off",
          "This agent's provider is turned off, and T3 Code sends the conversation to no other.",
        );
        yield* settings.updateSettings({ providerInstances: {} });
        // What fails around the request is logged elsewhere, under the same rule.
        const corrupt = sql`
          UPDATE orchestration_v2_projection_messages
          SET payload_json = json_set(payload_json, '$.createdBy', ${diagnostics})
        `.pipe(Effect.orDie, Effect.as(ANSWER));
        yield* expectFailure(corrupt, "unknown", unknown, [
          "agent catch-up failed",
          "ProjectionStoreReadError",
        ]);
      }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
    }),
  );

  test(
    "writes at most two at a time",
    Effect.gen(function* () {
      const stand = yield* model;
      const [two, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      stand.answer = Effect.suspend(() =>
        stand.asked.length === 2 ? Deferred.succeed(two, void 0) : Effect.void,
      ).pipe(Effect.andThen(Deferred.await(release)), Effect.as(ANSWER));
      for (const name of ["a", "b", "c"]) {
        const id = ThreadId.make(`thread:${name}`);
        yield* createThread({ id });
        yield* happen(turnEvents({ ...request, id: `ask-${name}` }, id));
        yield* happen(turnEvents({ ...work, id: `work-${name}` }, id));
      }
      yield* TestClock.setTime(at("08:25").epochMilliseconds);
      yield* (yield* service).sweep;
      yield* (yield* service).refresh(ThreadId.make("thread:a"));
      yield* Deferred.await(two);
      yield* TestClock.adjust("1 second");
      assert.equal(yield* askedCount, 2);
      yield* Deferred.succeed(release, void 0);
      yield* idle;
      assert.equal(yield* askedCount, 3);
    }),
  );

  test(
    "only reads: it stores no event and moves no visit",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const count = sql<{ readonly n: number }>`SELECT count(*) AS n FROM orchestration_events`;
      yield* createThread();
      yield* happen([...turnEvents(request), ...turnEvents(work)]);
      const [before] = yield* count;
      yield* sweepAt("08:25");
      assert.equal((yield* current)?.status, "ready");
      assert.deepEqual(yield* count, [before!]);
      const thread = yield* (yield* ProjectionStore.ProjectionStoreV2).getThread(threadId);
      assert.isNull(thread.lastVisitedAt);
    }),
  );

  test(
    "outlives a restart, unless the thread moved on meanwhile",
    Effect.gen(function* () {
      const restart = Effect.gen(function* () {
        const next = Context.get(yield* Layer.build(Layer.fresh(layerCatchUp)), service);
        yield* next.sweep;
        return yield* next.get(threadId);
      });
      yield* createThread();
      yield* happen([...turnEvents(request), ...turnEvents(work)]);
      yield* sweepAt("08:25");
      const kept: AgentCatchUp | null = yield* current;
      assert.deepEqual(yield* restart, kept);
      assert.equal(yield* askedCount, 1);

      yield* happen(turnEvents({ ...request, id: "back", time: "08:26", replyAt: "08:27" }), {
        unheard: true,
      });
      assert.isNull(yield* restart);
      assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(yield* fileOf));
    }),
  );

  test(
    "removes the provider's words that an earlier build stored in a failed one",
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      (yield* model).answer = Effect.fail(
        new TextGenerationError({ operation: "generateAgentCatchUp", detail: "exit 1" }),
      );
      yield* createThread();
      yield* happen([...turnEvents(request), ...turnEvents(work)]);
      yield* sweepAt("08:25");
      const safe = (yield* current)!;
      const file = yield* fileOf;
      const written = JSON.parse(yield* fileSystem.readFileString(file));
      const legacy = { ...safe, error: "key SYNTHETIC_SECRET_TOKEN_9f8e7d was refused" };
      yield* fileSystem.writeFileString(file, JSON.stringify({ ...written, catchUp: legacy }));

      const next = Context.get(yield* Layer.build(Layer.fresh(layerCatchUp)), service);
      const seen = yield* next.subscribe.pipe(
        Stream.tap((event) => (event.type === "snapshot" ? next.sweep : Effect.void)),
        Stream.take(2),
        Stream.runCollect,
      );
      assert.deepEqual(seen, [
        { type: "snapshot", catchUps: [] },
        { type: "updated", catchUp: safe },
      ]);
      assert.deepEqual(yield* next.get(threadId), safe);
      assert.deepEqual(yield* next.list, [safe]);
      assert.deepEqual(yield* next.subscribe.pipe(Stream.take(1), Stream.runCollect), [
        { type: "snapshot", catchUps: [safe] },
      ]);
      assert.deepEqual(JSON.parse(yield* fileSystem.readFileString(file)), written);
      assert.equal(yield* askedCount, 1);
    }),
  );

  test(
    "tells a subscriber what it holds and then what changes, following the server's own events",
    Effect.gen(function* () {
      const catchUps = yield* service;
      yield* createThread();
      yield* happen([...turnEvents(request), ...turnEvents(work)]);
      yield* TestClock.setTime(at("08:25").epochMilliseconds);
      const kind = (event: AgentCatchUpEvent) =>
        event.type === "updated" ? event.catchUp.status : event.type;
      const back = turnEvents({ ...request, id: "back", time: "08:27", replyAt: "08:28" });
      const seen = yield* catchUps.subscribe.pipe(
        Stream.map(kind),
        Stream.tap(
          Effect.fnUntraced(function* (seen) {
            if (seen === "snapshot") yield* catchUps.start();
            if (seen === "ready") yield* happen(back, { unheard: true });
          }),
        ),
        Stream.takeUntil((seen) => seen === "removed"),
        Stream.runCollect,
      );
      assert.deepEqual(seen, ["snapshot", "generating", "ready", "removed"]);
    }),
  );

  test(
    "writes none by itself when that is turned off",
    Effect.gen(function* () {
      yield* createThread();
      yield* happen([...turnEvents(request), ...turnEvents(work)]);
      yield* sweepAt("12:00");
      assert.equal(yield* askedCount, 0);
      yield* (yield* service).refresh(threadId);
      yield* idle;
      assert.equal((yield* current)?.status, "ready");
    }),
    { T3_AGENT_CATCHUP_IDLE_MINUTES: "off" },
  );
});
